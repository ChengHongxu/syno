import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, Modal, Tabs, Tag, Textarea } from "@syno/ui";
import { TagInput } from "../components/TagInput.tsx";
import { TagFilters } from "../components/TagFilters.tsx";
import { useWorkspaceTags } from "../lib/useWorkspaceTags.ts";
import { callOp } from "../lib/api.ts";
import { SPACE_LABEL } from "../lib/domain-labels.ts";
import { MemoryInboxDetail, type MemoryPrincipal } from "./MemoryInboxDetail.tsx";
import type { InboxSpaceOption } from "./inbox-space.ts";
import {
  MEMORY_ACTION_LABELS, MEMORY_KIND_LABELS, MEMORY_STATUS_LABELS, MEMORY_TAB_STATUSES,
  matchesMemoryFilters, memoryListFilters, memoryStatusLabel, mergeMemoryItems,
  SENSITIVITY_LABELS, type InitialMemoryState, type MemoryItem, type MemoryStatus, type MemoryTab,
} from "./memory-inbox.ts";
import styles from "./MemoryInboxSection.module.css";
import inboxStyles from "./ProposalInbox.module.css";

const EMPTY_LABELS: Record<MemoryTab, string> = {
  candidate: "暂无待确认的记忆",
  active: "暂无已确认的记忆",
  history: "暂无历史记录",
};

interface Props {
  hidden: boolean;
  token: string;
  spaces: InboxSpaceOption[];
  spaceFilter: string;
  filteredSpaceLabel?: string;
  onResetSpaceFilter: () => void;
  activeSpaceId?: string | null;
  initialMemoryState?: InitialMemoryState;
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
  tags: readonly string[];
  spaceFilter: string;
}

const memoryTabs = Object.keys(MEMORY_TAB_STATUSES) as MemoryTab[];
const memoryStatuses = Object.values(MEMORY_TAB_STATUSES).flat();

async function loadPages({ token, tags, spaceFilter }: MemoryQuery, previous: Pages, statuses = memoryStatuses) {
  const visited = await Promise.all(statuses.map(async (status) => {
    const current = previous[status];
    if (current && !current.nextCursor) return [status, current] as const;
    const page = await callOp<Page>("memory.list", {
      ...memoryListFilters(status, tags, spaceFilter),
      ...(current?.nextCursor ? { cursor: current.nextCursor } : {}),
    }, token);
    return [status, { ...page, memories: mergeMemoryItems(current?.memories ?? [], page.memories) }] as const;
  }));
  return { ...previous, ...Object.fromEntries(visited) };
}

export default function MemoryInboxSection(props: Props) {
  const {
    hidden, token, spaceFilter, filteredSpaceLabel, onResetSpaceFilter, activeSpaceId, initialMemoryState,
    refreshVersion, onMutated, spaces, getNodePath, onNavigateNode,
  } = props;
  const [tab, setTab] = useState<MemoryTab>(initialMemoryState?.tab ?? "candidate");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const { tags: workspaceTags } = useWorkspaceTags(token, 100, refreshVersion);
  const [principals, setPrincipals] = useState<MemoryPrincipal[]>([]);
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(initialMemoryState?.memoryId ?? null);
  const requestedId = useRef(initialMemoryState?.memoryId);
  const [result, setResult] = useState<{ query: MemoryQuery; pages: Pages } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const query = useMemo(() => ({ token, tags: selectedTags, spaceFilter }), [token, selectedTags, spaceFilter]);
  const spaceTags = useMemo(() => new Map(spaces.map((space) => [space.id, space.defaultTags])), [spaces]);
  const listSeqRef = useRef(0);
  const loadedDepth = useRef<{ query: MemoryQuery; depths: Partial<Record<MemoryTab, number>> }>({ query, depths: {} });
  const lastSpace = useRef(spaceFilter);
  const listRef = useRef<HTMLUListElement>(null);
  const focusOnBack = useRef<string | null>(null);

  const loadedItems = useMemo(() => result?.query.token === token
    ? mergeMemoryItems([], Object.values(result.pages).flatMap((page) => page.memories)) : [], [result, token]);
  const items = useMemo(() => loadedItems.filter((item) => result?.query === query
    ? MEMORY_TAB_STATUSES[tab].includes(item.status)
    : matchesMemoryFilters(item, tab, selectedTags, spaceFilter,
      item.visibility === "project" ? spaceTags.get(item.spaceId ?? "") : undefined))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.memoryId.localeCompare(a.memoryId)),
  [loadedItems, result, query, tab, selectedTags, spaceFilter, spaceTags]);
  const selected = items.find((item) => item.memoryId === selectedId);

  const loadList = useCallback(async (more?: { previous: Pages; tab: MemoryTab }) => {
    const seq = ++listSeqRef.current;
    const depths = loadedDepth.current.query === query ? loadedDepth.current.depths : {};
    setLoading(true);
    setLoadError(null);
    try {
      let pages = await loadPages(query, more?.previous ?? {}, more ? [...MEMORY_TAB_STATUSES[more.tab]] : undefined);
      if (!more) {
        // Preserve loaded items across mutations in any memory tab.
        for (let page = 1; page < Math.max(1, ...Object.values(depths)); page++) {
          if (seq !== listSeqRef.current) return;
          const statuses = memoryTabs.filter((tab) => (depths[tab] ?? 1) > page)
            .flatMap((tab) => MEMORY_TAB_STATUSES[tab]);
          pages = await loadPages(query, pages, statuses);
        }
      }
      const id = requestedId.current;
      if (!more && id && !query.tags.length && query.spaceFilter === "all" &&
        !pages.active?.memories.some((item) => item.memoryId === id)) {
        const item = await callOp<MemoryItem>("memory.get", { memoryId: id }, token).catch(() => null);
        if (item?.status === "active" && pages.active) {
          pages = { ...pages, active: { ...pages.active, memories: mergeMemoryItems(pages.active.memories, [item]) } };
        }
      }
      if (seq !== listSeqRef.current) return;
      loadedDepth.current = { query, depths: more ? { ...depths, [more.tab]: (depths[more.tab] ?? 1) + 1 } : depths };
      setResult({ query, pages });
      setSelectedId((id) => id && Object.values(pages).some(({ memories }) => memories.some((item) => item.memoryId === id)) ? id : null);
    } catch {
      if (seq === listSeqRef.current) setLoadError("加载记忆失败，请刷新列表。");
    } finally {
      if (seq === listSeqRef.current) setLoading(false);
    }
  }, [query, token]);

  useEffect(() => {
    void loadList();
    return () => { listSeqRef.current += 1; };
  }, [loadList, refreshVersion, retry]);

  useEffect(() => {
    if (lastSpace.current === spaceFilter) return;
    lastSpace.current = spaceFilter;
    requestedId.current = undefined;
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

  function changeFilters(nextTab: MemoryTab, nextTags: string[]) {
    if (nextTab === tab && nextTags === selectedTags) return;
    requestedId.current = undefined;
    if (nextTab !== tab) setSelectedId(null);
    setTab(nextTab);
    setSelectedTags(nextTags);
  }

  function backToList() {
    requestedId.current = undefined;
    focusOnBack.current = selectedId;
    setSelectedId(null);
  }

  const currentPages = result?.query === query ? result.pages : undefined;
  const hasMore = (value: MemoryTab) => MEMORY_TAB_STATUSES[value].some((status) => currentPages?.[status]?.nextCursor);
  const tabOptions = memoryTabs.map((value) => {
    const count = loadedItems.filter((item) => MEMORY_TAB_STATUSES[value].includes(item.status)).length;
    return { value, label: <>
      {MEMORY_STATUS_LABELS[value]}
      <Badge>{currentPages ? `${count}${hasMore(value) ? "+" : ""}` : loadError ? "—" : "…"}</Badge>
    </> };
  });

  return (
    <section className={styles.section} aria-label="记忆" hidden={hidden}>
      <div className={inboxStyles.subBar}>
        <Tabs aria-label="记忆状态" value={tab} options={tabOptions} onChange={(next) => changeFilters(next, selectedTags)} />
        <Button type="button" size="sm" variant="secondary" onClick={() => setCreating(true)}>+ 记录记忆</Button>
      </div>
      <div className={styles.tagFilters}>
        <TagFilters tags={workspaceTags.map(({ tag }) => tag)} selected={selectedTags}
          onChange={(tags) => changeFilters(tab, tags)} resetLabel="全部" />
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
                      data-memory-id={item.memoryId} onClick={() => { requestedId.current = undefined; setSelectedId(item.memoryId); }}>
                      <span className={styles.preview}>{item.content}</span>
                      <span className={styles.tags}>
                        {item.tags.map((tag) => <Tag key={tag} size="sm" color="teal">#{tag}</Tag>)}
                        <span>{MEMORY_KIND_LABELS[item.kind]}</span>
                        {statusLabel !== MEMORY_STATUS_LABELS[tab] && <Badge>{statusLabel}</Badge>}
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
            : items.length === 0 ? (
              <EmptyState>
                <div className={inboxStyles.emptyActionWrap}>
                  <span>{filteredSpaceLabel}{selectedTags.length > 0 ? "在所选标签下" : ""}{EMPTY_LABELS[tab]}</span>
                  {filteredSpaceLabel && (
                    <Button type="button" variant="secondary" size="sm" onClick={onResetSpaceFilter}>
                      查看全部{SPACE_LABEL}
                    </Button>
                  )}
                </div>
              </EmptyState>
            )
            : currentPages && hasMore(tab) && (
              <div className={styles.feedback}>
                <Button type="button" variant="secondary" size="sm" onClick={() => void loadList({ previous: currentPages, tab })}>加载更多</Button>
              </div>
            )}
        </div>
        <div className={styles.detailPane}>
          {selected ? (
            <>
              <Button type="button" size="sm" variant="ghost" className={styles.back} onClick={backToList}>返回列表</Button>
              <MemoryInboxDetail key={selected.memoryId} item={selected} token={token} spaces={spaces} activeSpaceId={activeSpaceId} principals={principals}
                getNodePath={getNodePath} onNavigateNode={onNavigateNode} onMutated={onMutated}
                onReload={() => setRetry((value) => value + 1)} />
            </>
          ) : items.length > 0 && <EmptyState>选择一条记忆查看详情</EmptyState>}
        </div>
      </div>

      {creating && !hidden && (
        <CreateMemory token={token} initialTags={selectedTags} spaceFilter={spaceFilter} onClose={() => setCreating(false)}
          onCreated={(memoryId) => {
            listSeqRef.current += 1;
            setCreating(false);
            setTab("candidate");
            requestedId.current = undefined;
            setSelectedTags([]);
            setSelectedId(memoryId);
            onMutated();
          }} />
      )}
    </section>
  );
}

function CreateMemory({ token, initialTags, spaceFilter, onClose, onCreated }: {
  token: string;
  initialTags: string[];
  spaceFilter: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [content, setContent] = useState("");
  const [tags, setTags] = useState(initialTags);
  const [sensitivity, setSensitivity] = useState<MemoryItem["sensitivity"]>("normal");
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
        content: content.trim(), tags, kind, sensitivity, sourceRefs: [sourceRef],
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
        <div className={styles.field}>内容标签
          <TagInput token={token} value={tags} onChange={setTags} disabled={busy} label="内容标签" />
        </div>
        <div className={styles.fields}>
          <label className={styles.field}>信息级别
            <select value={sensitivity} onChange={(event) => setSensitivity(event.target.value as MemoryItem["sensitivity"])} disabled={busy}>
              {Object.entries(SENSITIVITY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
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
