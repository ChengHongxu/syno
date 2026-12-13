import { useEffect, useState, type FormEvent } from "react";
import { Button, EmptyState, Modal, Tag, Textarea } from "@syno/ui";
import { callOp } from "../lib/api.ts";
import { CONTENT_SCOPES, SCOPE_LABELS, type ContentScope } from "../lib/scope-labels.ts";
import { MemoryInboxDetail, type MemoryPrincipal } from "./MemoryInboxDetail.tsx";
import type { InboxSpaceOption } from "./inbox-space.ts";
import { MEMORY_KIND_LABELS, memoryListFilters, type MemoryItem, type MemoryStatus, type MemoryTab, type ScopeFilter } from "./memory-inbox.ts";
import styles from "./MemoryInboxSection.module.css";

const TABS: Record<MemoryTab, { label: string; empty: string; statuses: MemoryStatus[] }> = {
  candidate: { label: "待确认", empty: "暂无待确认的记忆", statuses: ["candidate"] },
  active: { label: "生效中", empty: "暂无生效中的记忆", statuses: ["active"] },
  history: { label: "历史记录", empty: "暂无历史记录", statuses: ["superseded", "rejected"] },
};

interface Props {
  token: string;
  spaces: InboxSpaceOption[];
  spaceFilter: string;
  getNodePath?: (nodeId: string) => string | undefined;
  onNavigateNode?: (nodeId: string) => void;
  onMutated: () => Promise<void>;
}

interface Page {
  memories: MemoryItem[];
  nextCursor: string | null;
}

async function loadPages(token: string, tab: MemoryTab, scope: ScopeFilter, spaceFilter: string, previous: Partial<Record<MemoryStatus, Page>> = {}) {
  const pages = await Promise.all(TABS[tab].statuses.map(async (status) => {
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
  const { token, spaceFilter, onMutated } = props;
  const [tab, setTab] = useState<MemoryTab>("candidate");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [principals, setPrincipals] = useState<MemoryPrincipal[]>([]);
  const [creating, setCreating] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [createdId, setCreatedId] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setPrincipals([]);
    void callOp<{ principals: MemoryPrincipal[] }>("principal.list", {}, token).then(({ principals }) => {
      if (current) setPrincipals(principals);
    }).catch(() => {});
    return () => { current = false; };
  }, [token]);

  function refreshInbox() {
    setRefresh((value) => value + 1);
    void onMutated();
  }

  return (
    <section className={styles.section} aria-label="记忆">
      <div className={styles.toolbar}>
        <div className={styles.filters} role="group" aria-label="记忆状态">
          {(Object.keys(TABS) as MemoryTab[]).map((value) => (
            <Button key={value} type="button" size="sm" variant="ghost" aria-pressed={tab === value}
              onClick={() => { setTab(value); setCreatedId(null); }}>
              {TABS[value].label}
            </Button>
          ))}
        </div>
        <Button type="button" size="sm" variant="secondary" onClick={() => setCreating(true)}>+ 记录记忆</Button>
        <div className={styles.scopeFilters} role="group" aria-label="按标签筛选记忆">
          {(["all", ...CONTENT_SCOPES] as const).map((value) => (
            <Button key={value} type="button" size="sm" variant="ghost" aria-pressed={scope === value}
              onClick={() => { setScope(value); setCreatedId(null); }}>
              {value === "all" ? "全部" : SCOPE_LABELS[value]}
            </Button>
          ))}
        </div>
      </div>

      <MemoryList key={[tab, scope, spaceFilter, refresh].join(":")} {...props} tab={tab} scope={scope} principals={principals}
        initialId={createdId} onRefresh={() => { setCreatedId(null); refreshInbox(); }} />

      {creating && (
        <CreateMemory token={token} scopeFilter={scope} spaceFilter={spaceFilter} onClose={() => setCreating(false)}
          onCreated={(memoryId) => {
            setCreating(false);
            setCreatedId(memoryId);
            setTab("candidate");
            setScope("all");
            refreshInbox();
          }} />
      )}
    </section>
  );
}

function MemoryList({ token, spaceFilter, spaces, getNodePath, onNavigateNode, tab, scope, principals, initialId, onRefresh }: Omit<Props, "onMutated"> & {
  tab: MemoryTab;
  scope: ScopeFilter;
  principals: MemoryPrincipal[];
  initialId: string | null;
  onRefresh: () => void;
}) {
  const [pages, setPages] = useState<Partial<Record<MemoryStatus, Page>>>({});
  const [selectedId, setSelectedId] = useState(initialId);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setLoadError(null);
    void loadPages(token, tab, scope, spaceFilter).then((next) => {
      if (current) setPages(next);
    }).catch(() => {
      if (current) setLoadError("加载记忆失败，请重试。");
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [token, tab, scope, spaceFilter, retry]);

  const items = [...new Map(Object.values(pages).flatMap((page) => page.memories)
    .map((item) => [item.memoryId, item])).values()]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.memoryId.localeCompare(a.memoryId));
  const selected = items.find((item) => item.memoryId === selectedId);

  async function loadMore() {
    setLoading(true);
    setLoadError(null);
    try {
      setPages(await loadPages(token, tab, scope, spaceFilter, pages));
    } catch {
      setLoadError("加载更多记忆失败，请刷新列表。");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className={styles.split} data-detail={Boolean(selected) || undefined}>
      <div className={styles.listPane}>
        {items.length > 0 && (
          <ul className={styles.list} aria-label="记忆列表">
            {items.map((item) => (
              <li key={item.memoryId}>
                <button type="button" className={styles.item} aria-current={item === selected || undefined}
                  onClick={() => setSelectedId(item.memoryId)}>
                  <span className={styles.preview}>{item.content}</span>
                  <span className={styles.tags}>
                    <Tag size="sm" color="teal">{SCOPE_LABELS[item.scope]}</Tag>
                    <span>{MEMORY_KIND_LABELS[item.kind]}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {loadError ? (
          <div className={styles.feedback}>
            <p role="alert">{loadError}</p>
            <Button type="button" variant="secondary" size="sm" onClick={() => setRetry((value) => value + 1)}>刷新列表</Button>
          </div>
        ) : loading ? <p className={styles.feedback} role="status">加载中…</p>
          : items.length === 0 ? <EmptyState>{TABS[tab].empty}</EmptyState>
          : Object.values(pages).some((page) => page.nextCursor) && (
            <div className={styles.feedback}>
              <Button type="button" variant="secondary" size="sm" onClick={() => void loadMore()}>加载更多</Button>
            </div>
          )}
      </div>
      <div className={styles.detailPane}>
        {selected ? (
          <>
            <Button type="button" size="sm" variant="ghost" className={styles.back} onClick={() => setSelectedId(null)}>返回列表</Button>
            <MemoryInboxDetail key={[selected.memoryId, selected.revision].join(":")} item={selected} token={token} spaces={spaces} principals={principals}
              getNodePath={getNodePath} onNavigateNode={onNavigateNode} onRefresh={onRefresh} />
          </>
        ) : items.length > 0 && <EmptyState>选择一条记忆查看详情</EmptyState>}
      </div>
    </div>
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
